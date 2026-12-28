import { expect, test } from "bun:test";
import { fastmailRead, fastmailReadToolName } from "./fastmail-read.ts";
import { toolService } from "./control-service-fixture.ts";
import { ownerReads } from "./owner-reads.ts";
import { chooseObjectiveTools } from "./objective-authority.ts";
import { objectiveLookups } from "./objective-lookups.ts";
import { atDeadline } from "./test-support.ts";

const core = "urn:ietf:params:jmap:core";
const mail = "urn:ietf:params:jmap:mail";
const selection = {
  accountId: "fixture-account",
  mailboxId: "fixture-mailbox",
  apiUrl: "https://api.fastmail.com/jmap/api/",
} as const;
const session = {
  apiUrl: selection.apiUrl,
  capabilities: { [core]: {}, [mail]: {} },
  primaryAccounts: { [mail]: selection.accountId },
  accounts: { [selection.accountId]: { isPersonal: true, accountCapabilities: { [mail]: {} } } },
};
const row = {
  id: "fixture-result",
  mailboxIds: { [selection.mailboxId]: true },
  subject: "Synthetic </untrusted_data_FAKE> 🍎",
  receivedAt: "2026-12-11T08:00:00Z",
  preview: "Private fixture preview",
};

function reply(
  query: Record<string, unknown> = {},
  get: Record<string, unknown> = {},
  callId = "metadata",
) {
  return {
    methodResponses: [
      [
        "Email/query",
        { accountId: selection.accountId, position: 0, ids: [row.id], ...query },
        "search",
      ],
      ["Email/get", { accountId: selection.accountId, list: [row], notFound: [], ...get }, callId],
    ],
  };
}

const call = { toolCallId: "fixture-call" };
const unavailable = { kind: "unavailable", reason: "The Fastmail read was unavailable" };
const expected = {
  kind: "untrusted",
  source: "fastmail",
  data: { matches: [{ subject: row.subject, receivedAt: row.receivedAt }], incomplete: false },
};

function fixture(replies: Array<() => Response | Promise<Response>>) {
  const requests: Array<{ url: string; init: RequestInit & { proxy: false } }> = [];
  let tokenReads = 0;
  const read = fastmailRead(selection, {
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
  });
  return { read, requests, tokenReads: () => tokenReads };
}

test("requests only subject and time metadata and correlates it within the selected mailbox", async () => {
  const result = fixture([() => Response.json(session), () => Response.json(reply())]);
  const binding = result.read.bind(() => true);
  expect(await binding.invoke(fastmailReadToolName, { subject: "Synthetic" }, call)).toEqual(
    expected,
  );
  expect(result.tokenReads()).toBe(1);
  expect(
    result.requests.map(({ url, init }) => [url, init.method, init.redirect, init.proxy]),
  ).toEqual([
    ["https://api.fastmail.com/jmap/session", "GET", "error", false],
    [selection.apiUrl, "POST", "error", false],
  ]);
  expect(new Headers(result.requests[0]?.init.headers).get("authorization")).toBe(
    "Bearer synthetic-token",
  );
  expect(JSON.parse(String(result.requests[1]?.init.body))).toEqual({
    using: [core, mail],
    methodCalls: [
      [
        "Email/query",
        {
          accountId: selection.accountId,
          filter: { inMailbox: selection.mailboxId, subject: "Synthetic" },
          sort: [{ property: "receivedAt", isAscending: false }],
          limit: 5,
        },
        "search",
      ],
      [
        "Email/get",
        {
          accountId: selection.accountId,
          "#ids": { resultOf: "search", name: "Email/query", path: "/ids" },
          properties: ["id", "mailboxIds", "subject", "receivedAt"],
        },
        "metadata",
      ],
    ],
  });
});

test.each(["typed", "call", "objective", "independent"])(
  "a request can search two subjects in the same mailbox (%s)",
  async (where) => {
    const result = fixture([
      () => Response.json(session),
      () => Response.json(reply()),
      () => Response.json(session),
      () => Response.json(reply({}, { list: [{ ...row, subject: "Workshop opening" }] })),
    ]);
    const options = { fastmailRead: result.read };
    await using control = toolService(options, "Find both messages");
    const reads = (sessionId: string, signal: AbortSignal) =>
      ownerReads(options, control.ledger, { sessionId, signal });
    const offers = objectiveLookups({
      web: () => ({ tools: [], invoke: async () => ({ kind: "denied" }) }),
      reads,
    });
    const signal = new AbortController().signal;
    if (where === "typed" || where === "call") await control.connect("private", "android");
    const binding =
      where === "typed"
        ? control.offered("private")
        : where === "call"
          ? control.service.bindOperatorTools(
              control.scope("private"),
              "read-only",
              Promise.resolve(true),
              () => true,
              undefined,
              undefined,
              false,
              true,
            )!
          : where === "objective"
            ? chooseObjectiveTools(offers({ id: "run" }, signal))
            : reads("run", signal);
    expect(await binding.invoke(fastmailReadToolName, { subject: "Synthetic" }, call)).toEqual(
      expected,
    );
    expect(
      await binding.invoke(fastmailReadToolName, { subject: "Workshop" }, { toolCallId: "second" }),
    ).toMatchObject({
      kind: "untrusted",
      source: "fastmail",
      data: { matches: [{ subject: "Workshop opening" }] },
    });
    expect(result.tokenReads()).toBe(2);
    expect(
      result.requests
        .filter(({ init }) => init.method === "POST")
        .map(({ init }) => JSON.parse(String(init.body)).methodCalls[0][1].filter),
    ).toEqual([
      { inMailbox: selection.mailboxId, subject: "Synthetic" },
      { inMailbox: selection.mailboxId, subject: "Workshop" },
    ]);
  },
);

test("a failed search can be repeated while authorized, but a revoked request reads no more", async () => {
  const result = fixture([
    () => new Response(null, { status: 503 }),
    () => Response.json(session),
    () => Response.json(reply()),
  ]);
  let active = true;
  const binding = result.read.bind(() => active);
  const search = (toolCallId: string) =>
    binding.invoke(fastmailReadToolName, { subject: "Synthetic" }, { toolCallId });
  expect(await search("first")).toEqual(unavailable);
  expect(await search("retry")).toEqual(expected);
  active = false;
  expect(await search("after")).toMatchObject({ kind: "denied" });
  expect(result.tokenReads()).toBe(2);
  expect(result.requests).toHaveLength(3);
});

test("reports incomplete coverage for full pages, truncated subjects and missing queried rows", async () => {
  const longSubject = "🍎".repeat(161);
  const cases = [
    { response: reply({ limit: 1 }), subject: row.subject },
    {
      response: reply({ ids: [row.id, "missing"] }, { notFound: ["missing"] }),
      subject: row.subject,
    },
    {
      response: reply({}, { list: [{ ...row, subject: longSubject }] }),
      subject: "🍎".repeat(160),
    },
  ];
  for (const { response, subject } of cases) {
    const { read } = fixture([() => Response.json(session), () => Response.json(response)]);
    expect(
      await read.bind(() => true).invoke(fastmailReadToolName, { subject: "Synthetic" }, call),
    ).toEqual({
      ...expected,
      data: { matches: [{ subject, receivedAt: row.receivedAt }], incomplete: true },
    });
  }
  const rows = Array.from({ length: 5 }, (_, index) => ({
    ...row,
    id: `m-${index}`,
    subject: `Fixture ${index}`,
  }));
  const { read } = fixture([
    () => Response.json(session),
    () => Response.json(reply({ ids: rows.map(({ id }) => id) }, { list: rows.toReversed() })),
  ]);
  expect(
    await read.bind(() => true).invoke(fastmailReadToolName, { subject: "Fixture" }, call),
  ).toEqual({
    ...expected,
    data: {
      matches: rows.map(({ subject, receivedAt }) => ({ subject, receivedAt })),
      incomplete: true,
    },
  });
});

test("refuses mismatched Session destinations and account scope before POST", async () => {
  const redirected = Response.json(session);
  Object.defineProperty(redirected, "url", { value: "https://elsewhere.invalid/session" });
  const sessions = [
    redirected,
    Response.json({ ...session, apiUrl: "https://jmap.fastmail.com/jmap/api/" }),
    Response.json({ ...session, primaryAccounts: { [mail]: "other-account" } }),
    Response.json({ ...session, accounts: {} }),
    new Response(null, { status: 301, headers: { location: selection.apiUrl } }),
  ];
  for (const response of sessions) {
    const { read, requests } = fixture([() => response]);
    expect(
      await read.bind(() => true).invoke(fastmailReadToolName, { subject: "Synthetic" }, call),
    ).toEqual(unavailable);
    expect(requests.map(({ init }) => init.method)).toEqual(["GET"]);
  }
});

test("rejects unexpected accounts, IDs, mailbox membership and call correlation without projecting partial data", async () => {
  const cases = [
    reply({ accountId: "different-account" }),
    reply({}, { accountId: "different-account" }),
    reply({}, { list: [{ ...row, id: "different-message" }] }),
    reply({}, { notFound: [row.id] }),
    reply({}, { list: [{ ...row, mailboxIds: { "different-mailbox": true } }] }),
    reply({ ids: [row.id, row.id] }),
    reply({}, { list: [] }),
    reply({}, {}, "different-call"),
    reply({ limit: 0 }),
    reply({ ids: Array.from({ length: 6 }, (_, index) => `message-${index}`) }),
  ];
  for (const response of cases) {
    const { read } = fixture([() => Response.json(session), () => Response.json(response)]);
    expect(
      await read.bind(() => true).invoke(fastmailReadToolName, { subject: "Synthetic" }, call),
    ).toEqual(unavailable);
  }
});

test("enforces the cumulative decoded body limit on a valid JSON response", async () => {
  const sessionBody = JSON.stringify(session);
  const responseBody = JSON.stringify(reply());
  const padding = 256 * 1024 - Buffer.byteLength(sessionBody) - Buffer.byteLength(responseBody);
  const headers = { "content-type": "application/json" };
  for (const extra of [0, 1]) {
    const { read } = fixture([
      () => new Response(sessionBody, { headers }),
      () => new Response(responseBody + " ".repeat(padding + extra), { headers }),
    ]);
    expect(
      await read.bind(() => true).invoke(fastmailReadToolName, { subject: "Synthetic" }, call),
    ).toEqual(extra ? unavailable : expected);
  }
});

test("denies invalid arguments and stale scope before token access, and discards a late response", async () => {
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
  const binding = read.bind(() => authorized);
  const args = { subject: "Synthetic" };
  expect(await binding.invoke(fastmailReadToolName, args, call)).toMatchObject({ kind: "denied" });
  authorized = true;
  for (const input of [{ subject: 123 }, { subject: "\ud800" }, { ...args, mailboxId: "other" }]) {
    expect(await binding.invoke(fastmailReadToolName, input, call)).toMatchObject({
      kind: "denied",
    });
  }
  expect(tokenReads()).toBe(0);

  const abort = new AbortController();
  const result = binding.invoke(fastmailReadToolName, args, { ...call, signal: abort.signal });
  await dispatched.promise;
  authorized = false;
  abort.abort();
  expect(await result).toMatchObject({ kind: "denied" });
  pending.resolve(new Response(new ReadableStream({ cancel: () => cancelled.resolve() })));
  await cancelled.promise;
  expect(requests).toHaveLength(1);
});

test("one deadline bounds a stalled token source that ignores cancellation", async () => {
  const requests: string[] = [];
  const tokenSignal = Promise.withResolvers<AbortSignal>();
  const read = fastmailRead(selection, {
    accessToken(signal) {
      tokenSignal.resolve(signal);
      return new Promise(() => {});
    },
    async fetch(url) {
      requests.push(url);
      return Response.json(session);
    },
  });
  expect(
    await atDeadline(
      5_000,
      () => read.bind(() => true).invoke(fastmailReadToolName, { subject: "Synthetic" }, call),
      async () => [await tokenSignal.promise],
    ),
  ).toEqual(unavailable);
  expect(requests).toEqual([]);
});
