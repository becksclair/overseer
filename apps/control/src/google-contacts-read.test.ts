import { expect, test } from "bun:test";
import { googleContactsRead, googleContactsReadToolName } from "./google-contacts-read.ts";
import { atDeadline } from "./test-support.ts";

const group = "contactGroups/fixture-family";
const members = ["people/c1", "people/c2", "people/c3", "people/c4", "people/c5"];
const groupUrl = `https://people.googleapis.com/v1/${group}?maxMembers=50&groupFields=groupType%2CmemberCount`;
const batchUrl = (names: readonly string[]) =>
  "https://people.googleapis.com/v1/people:batchGet?personFields=names&sources=READ_SOURCE_TYPE_CONTACT" +
  names.map((name) => `&resourceNames=${encodeURIComponent(name)}`).join("");

const contact = (displayName: string, givenName?: string, familyName?: string) => ({
  metadata: { source: { type: "CONTACT", id: "fixture-source" } },
  displayName,
  givenName,
  familyName,
});
const profile = (displayName: string) => ({
  metadata: { source: { type: "PROFILE", id: "fixture-profile" } },
  displayName,
});
const people: Record<string, unknown> = {
  "people/c1": { names: [contact("Priya Natarajan", "Priya", "Natarajan")] },
  // A profile name alone never counts as the owner's contact entry.
  "people/c2": { names: [profile("Priya Profile")] },
  "people/c3": { names: [contact("priya lowercase", "priya")] },
  "people/c4": { names: [contact("Sam Okafor", "Sam", "Okafor")] },
  // A second contact with the same name is returned too, so the ambiguity stays visible.
  "people/c5": {
    names: [profile("Priya From Profile"), contact("Priya Natarajan", "Priya", "Natarajan")],
    emailAddresses: [{ value: "never-projected@example.invalid" }],
  },
};

function groupReply(overrides: Record<string, unknown> = {}) {
  return {
    resourceName: group,
    groupType: "USER_CONTACT_GROUP",
    memberCount: members.length,
    memberResourceNames: members,
    ...overrides,
  };
}
function batchReply(
  names: readonly string[] = members,
  extra: Record<string, unknown> = {},
  directory: Record<string, unknown> = people,
) {
  return {
    responses: names.map((name) => ({
      requestedResourceName: name,
      person: { resourceName: name, etag: "fixture-etag", ...(directory[name] as object) },
      ...(extra[name] as object),
    })),
  };
}

const call = { toolCallId: "fixture-call" };
const unavailable = { kind: "unavailable", reason: "The Contacts read was unavailable" };
const result = (matches: string[], incomplete = false) => ({
  kind: "untrusted",
  source: "google-contacts",
  data: { matches: matches.map((displayName) => ({ displayName })), incomplete },
});

function fixture(replies: Array<() => Response | Promise<Response>>) {
  const requests: Array<{ url: string; init: RequestInit & { proxy: false } }> = [];
  let tokenReads = 0;
  const read = googleContactsRead(
    { groupResourceName: group },
    {
      async accessToken() {
        tokenReads++;
        return "synthetic-token";
      },
      async fetch(url, init) {
        const body = replies[requests.length];
        requests.push({ url, init });
        if (!body) throw new Error("Unexpected request");
        return body();
      },
    },
  );
  return { read, requests, tokenReads: () => tokenReads };
}

const lookUp = async (replies: Array<() => Response | Promise<Response>>, prefix = "Priya") =>
  fixture(replies)
    .read.bind(prefix, () => true)
    .invoke(googleContactsReadToolName, {}, call);

test("returns only contact-sourced display names that start with the caller's exact prefix", async () => {
  const { read, requests, tokenReads } = fixture([
    () => Response.json(groupReply()),
    () => Response.json(batchReply()),
    () => Response.json(groupReply()),
    () => Response.json(batchReply()),
  ]);
  const binding = read.bind("Priya", () => true);
  expect(binding.tools.map(({ name }) => name)).toEqual([googleContactsReadToolName]);
  for (let count = 0; count < 2; count++)
    expect(await binding.invoke(googleContactsReadToolName, {}, call)).toEqual(
      result(["Priya Natarajan", "Priya Natarajan"]),
    );
  expect(tokenReads()).toBe(2);
  expect(requests.map(({ url, init }) => [url, init.method, init.redirect, init.proxy])).toEqual([
    [groupUrl, "GET", "error", false],
    [batchUrl(members), "GET", "error", false],
    [groupUrl, "GET", "error", false],
    [batchUrl(members), "GET", "error", false],
  ]);
  expect(new Headers(requests[1]?.init.headers).get("authorization")).toBe(
    "Bearer synthetic-token",
  );
});

test("the model cannot choose or widen the lookup", async () => {
  const { read, tokenReads } = fixture([]);
  const binding = read.bind("Priya", () => true);
  for (const args of [{ name: "S" }, { prefix: "" }, "Priya", null])
    expect(await binding.invoke(googleContactsReadToolName, args, call)).toMatchObject({
      kind: "denied",
    });
  expect(await binding.invoke("fastmail_search_subjects", {}, call)).toMatchObject({
    kind: "denied",
  });
  expect(tokenReads()).toBe(0);
});

test("refuses system groups, other groups and unusable prefixes", async () => {
  const dependencies = {
    accessToken: async () => "synthetic-token",
    fetch: async () => Response.json({}),
  };
  for (const groupResourceName of [
    "contactGroups/myContacts",
    "contactGroups/starred",
    "contactGroups/all",
    "contactGroups/family",
    "contactGroups/friends",
    "contactGroups/coworkers",
    "people/c1",
    "contactGroups/../people",
  ])
    expect(() => googleContactsRead({ groupResourceName }, dependencies)).toThrow();
  const read = googleContactsRead({ groupResourceName: group }, dependencies);
  for (const prefix of ["", "   ", "\u0007Priya", "\ud800", "x".repeat(65)])
    expect(() => read.bind(prefix, () => true)).toThrow();

  for (const reply of [
    groupReply({ groupType: "SYSTEM_CONTACT_GROUP" }),
    groupReply({ resourceName: "contactGroups/other" }),
    groupReply({ memberResourceNames: ["people/c1", "people/c1"] }),
    groupReply({ memberCount: 1 }),
    groupReply({ memberCount: undefined }),
    groupReply({ memberResourceNames: Array.from({ length: 51 }, (_, i) => `people/c${i}`) }),
  ]) {
    const { read: selected, requests } = fixture([() => Response.json(reply)]);
    expect(
      await selected.bind("Priya", () => true).invoke(googleContactsReadToolName, {}, call),
    ).toEqual(unavailable);
    expect(requests).toHaveLength(1);
  }
});

test("correlates every response to exactly one requested member", async () => {
  const outsider = batchReply();
  outsider.responses[0]!.requestedResourceName = "people/outsider";
  const duplicate = batchReply();
  duplicate.responses[1]!.requestedResourceName = "people/c1";
  for (const reply of [
    outsider,
    duplicate,
    batchReply(members.slice(1)),
    batchReply(members, { "people/c4": { status: { code: 7 } } }),
    batchReply(members, { "people/c4": { person: undefined } }),
    { responses: [...batchReply().responses, { requestedResourceName: "people/c1" }] },
    {
      responses: [
        ...batchReply().responses,
        {
          requestedResourceName: "people/outsider",
          person: { names: [contact("Priya Outsider", "Priya")] },
        },
      ],
    },
  ])
    expect(await lookUp([() => Response.json(groupReply()), () => Response.json(reply)])).toEqual(
      unavailable,
    );
});

test("reports incomplete coverage for omitted members, unread members and truncated names", async () => {
  expect(
    await lookUp([
      () => Response.json(groupReply()),
      () => Response.json(batchReply(members, { "people/c5": { status: { code: 5 } } })),
    ]),
  ).toEqual(result(["Priya Natarajan"], true));
  expect(
    await lookUp([
      () => Response.json(groupReply({ memberCount: 120 })),
      () => Response.json(batchReply()),
    ]),
  ).toEqual(result(["Priya Natarajan", "Priya Natarajan"], true));

  const many = Array.from({ length: 7 }, (_, i) => `people/m${i}`);
  const manyPeople = Object.fromEntries(
    many.map((name) => [name, { names: [contact(`Priya ${name}`)] }]),
  );
  expect(
    await lookUp([
      () => Response.json(groupReply({ memberCount: 7, memberResourceNames: many })),
      () => Response.json(batchReply(many, {}, manyPeople)),
    ]),
  ).toEqual(
    result(
      many.slice(0, 5).map((name) => `Priya ${name}`),
      true,
    ),
  );

  const long = { "people/long": { names: [contact(`Priya ${"🍎".repeat(100)}`)] } };
  expect(
    await lookUp([
      () => Response.json(groupReply({ memberCount: 1, memberResourceNames: ["people/long"] })),
      () => Response.json(batchReply(["people/long"], {}, long)),
    ]),
  ).toEqual(result([`Priya ${"🍎".repeat(74)}`], true));

  // A matching contact with nothing to display is missing coverage, not silently absent.
  const blank = { "people/blank": { names: [contact("", "Priya")] } };
  expect(
    await lookUp([
      () => Response.json(groupReply({ memberCount: 1, memberResourceNames: ["people/blank"] })),
      () => Response.json(batchReply(["people/blank"], {}, blank)),
    ]),
  ).toEqual(result([], true));
  expect(
    await lookUp([
      () => Response.json(groupReply({ memberCount: 3, memberResourceNames: undefined })),
    ]),
  ).toEqual(result([], true));

  const { read, requests } = fixture([
    () => Response.json(groupReply({ memberCount: 0, memberResourceNames: undefined })),
  ]);
  expect(await read.bind("Priya", () => true).invoke(googleContactsReadToolName, {}, call)).toEqual(
    result([]),
  );
  expect(requests).toHaveLength(1);
});

const wholeGroup = () => [() => Response.json(groupReply()), () => Response.json(batchReply())];

test("matches given and family names and compares prefixes in NFC", async () => {
  expect(await lookUp(wholeGroup(), "Nat")).toEqual(result(["Priya Natarajan", "Priya Natarajan"]));
  expect(await lookUp(wholeGroup(), "Oka")).toEqual(result(["Sam Okafor"]));

  const accents = {
    "people/composed": { names: [contact("Zo\u00eb Lane", "Zo\u00eb")] },
    "people/decomposed": { names: [contact("Zoe\u0308 Hart", "Zoe\u0308")] },
  };
  const names = Object.keys(accents);
  for (const prefix of ["Zo\u00eb", "Zoe\u0308"])
    expect(
      await lookUp(
        [
          () => Response.json(groupReply({ memberCount: 2, memberResourceNames: names })),
          () => Response.json(batchReply(names, {}, accents)),
        ],
        prefix,
      ),
    ).toEqual(result(["Zo\u00eb Lane", "Zoe\u0308 Hart"]));
});

test("refuses unusable tokens and responses outside the expected transport", async () => {
  for (const token of [undefined, "", "bad token", "x".repeat(2049)]) {
    const requests: string[] = [];
    const read = googleContactsRead(
      { groupResourceName: group },
      {
        accessToken: async () => token,
        async fetch(url) {
          requests.push(url);
          return Response.json(groupReply());
        },
      },
    );
    expect(
      await read.bind("Priya", () => true).invoke(googleContactsReadToolName, {}, call),
    ).toEqual(unavailable);
    expect(requests).toEqual([]);
  }

  // An empty group would otherwise succeed with one request, so only the guard can fail these.
  const empty = groupReply({ memberCount: 0, memberResourceNames: undefined });
  expect(await lookUp([() => Response.json(empty)])).toEqual(result([]));
  const redirected = Response.json(empty);
  Object.defineProperty(redirected, "redirected", { value: true });
  const elsewhere = Response.json(empty);
  Object.defineProperty(elsewhere, "url", { value: "https://people.googleapis.com/v1/other" });
  for (const reply of [
    () => Response.json(empty, { status: 403 }),
    () => redirected,
    () => elsewhere,
  ])
    expect(await lookUp([reply])).toEqual(unavailable);

  const { read, requests } = fixture([
    () => Response.json(groupReply({ memberCount: 0, memberResourceNames: undefined })),
  ]);
  await read.bind("Priya", () => true).invoke(googleContactsReadToolName, {}, call);
  const headers = new Headers(requests[0]?.init.headers);
  expect([requests[0]?.init.cache, headers.get("accept")]).toEqual([
    "no-store",
    "application/json",
  ]);
});

test("enforces the cumulative decoded body limit across both responses", async () => {
  const groupBody = JSON.stringify(groupReply());
  const batchBody = JSON.stringify(batchReply());
  const padding = 256 * 1024 - Buffer.byteLength(groupBody) - Buffer.byteLength(batchBody);
  const headers = { "content-type": "application/json" };
  for (const extra of [0, 1])
    expect(
      await lookUp([
        () => new Response(groupBody, { headers }),
        () => new Response(batchBody + " ".repeat(padding + extra), { headers }),
      ]),
    ).toEqual(extra ? unavailable : result(["Priya Natarajan", "Priya Natarajan"]));
  expect(
    await lookUp([() => new Response(groupBody, { headers: { "content-type": "text/plain" } })]),
  ).toEqual(unavailable);
});

test("denies stale scope before token access and discards a late response", async () => {
  const pending = Promise.withResolvers<Response>();
  const dispatched = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const { read, requests, tokenReads } = fixture([
    () => {
      dispatched.resolve();
      return pending.promise;
    },
  ]);
  let authorized = false;
  const binding = read.bind("Priya", () => authorized);
  expect(await binding.invoke(googleContactsReadToolName, {}, call)).toMatchObject({
    kind: "denied",
  });
  expect(tokenReads()).toBe(0);

  authorized = true;
  const abort = new AbortController();
  const late = binding.invoke(googleContactsReadToolName, {}, { ...call, signal: abort.signal });
  await dispatched.promise;
  authorized = false;
  abort.abort();
  expect(await late).toMatchObject({ kind: "denied" });
  pending.resolve(new Response(new ReadableStream({ cancel: () => cancelled.resolve() })));
  await cancelled.promise;
  expect(requests).toHaveLength(1);
});

test("the same deadline bounds a stalled second request", async () => {
  const dispatched = Promise.withResolvers<void>();
  const { read, requests } = fixture([
    () => Response.json(groupReply()),
    () => {
      dispatched.resolve();
      return new Promise<Response>(() => {});
    },
  ]);
  expect(
    await atDeadline(
      5_000,
      () => read.bind("Priya", () => true).invoke(googleContactsReadToolName, {}, call),
      async () => {
        await dispatched.promise;
        return [requests[1]!.init.signal!];
      },
    ),
  ).toEqual(unavailable);
  expect(requests.map(({ url }) => url)).toEqual([groupUrl, batchUrl(members)]);
});

test("one deadline bounds a stalled token source that ignores cancellation", async () => {
  const requests: string[] = [];
  const tokenSignal = Promise.withResolvers<AbortSignal>();
  const read = googleContactsRead(
    { groupResourceName: group },
    {
      accessToken(signal) {
        tokenSignal.resolve(signal);
        return new Promise(() => {});
      },
      async fetch(url) {
        requests.push(url);
        return Response.json(groupReply());
      },
    },
  );
  expect(
    await atDeadline(
      5_000,
      () => read.bind("Priya", () => true).invoke(googleContactsReadToolName, {}, call),
      async () => [await tokenSignal.promise],
    ),
  ).toEqual(unavailable);
  expect(requests).toEqual([]);
});
