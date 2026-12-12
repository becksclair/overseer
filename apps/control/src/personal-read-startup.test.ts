import { afterEach, expect, test } from "bun:test";
import { chmod, link, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fastmailReadToolName } from "./fastmail-read.ts";
import { configureFastmailRead } from "./personal-read-startup.ts";

const core = "urn:ietf:params:jmap:core";
const mail = "urn:ietf:params:jmap:mail";
const variable = "OVERSEER_FASTMAIL_READ_CONFIG";
const config = {
  accountId: "fixture-account",
  mailboxId: "fixture-mailbox",
  apiUrl: "https://api.fastmail.com/jmap/api/",
  token: "fmu1-synthetic-token",
};
const session = {
  apiUrl: config.apiUrl,
  capabilities: { [core]: {}, [mail]: {} },
  primaryAccounts: { [mail]: config.accountId },
  accounts: { [config.accountId]: { isPersonal: true, accountCapabilities: { [mail]: {} } } },
};
const row = {
  id: "fixture-result",
  mailboxIds: { [config.mailboxId]: true },
  subject: "Synthetic subject",
  receivedAt: "2026-12-11T08:00:00Z",
};
const search = {
  methodResponses: [
    ["Email/query", { accountId: config.accountId, position: 0, ids: [row.id] }, "search"],
    ["Email/get", { accountId: config.accountId, list: [row], notFound: [] }, "metadata"],
  ],
};
const revoked = { kind: "denied", reason: "Fastmail read is no longer authorized" };
const call = { toolCallId: "fixture-call" };
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

async function fixture(contents: unknown = config, mode = 0o600) {
  const directory = await mkdtemp(join(tmpdir(), "overseer-personal-read-"));
  directories.push(directory);
  const path = join(directory, "fastmail.json");
  await writeFile(path, typeof contents === "string" ? contents : JSON.stringify(contents), {
    mode,
  });
  await chmod(path, mode);
  const requests: Array<{ url: string; authorization: string | null }> = [];
  const replies: Array<() => Response | Promise<Response>> = [
    () => Response.json(session),
    () => Response.json(search),
  ];
  const fetch = async (url: string, init: RequestInit) => {
    requests.push({ url, authorization: new Headers(init.headers).get("authorization") });
    const reply = replies[requests.length - 1];
    if (!reply) throw new Error("Unexpected request");
    return reply();
  };
  const configure = (environment: NodeJS.ProcessEnv = { [variable]: path }) =>
    configureFastmailRead(environment, { fetch });
  return { directory, path, requests, replies, configure };
}

function invoke(read: NonNullable<ReturnType<typeof configureFastmailRead>>) {
  return read.bind(() => true).invoke(fastmailReadToolName, { subject: "Synthetic" }, call);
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

test("nothing is configured or read unless the owner names a config file", async () => {
  const { configure, requests } = await fixture();
  expect(configure({})).toBeUndefined();
  expect(configure({ [variable]: "" })).toBeUndefined();
  expect(requests).toEqual([]);
});

test("a private owner config offers the selected mailbox with only its own token", async () => {
  const { configure, requests } = await fixture();
  const read = configure()!;
  expect(read.bind(() => true).tools.map(({ name }) => name)).toEqual([fastmailReadToolName]);
  expect(requests).toEqual([]);
  expect(await invoke(read)).toEqual({
    kind: "untrusted",
    source: "fastmail",
    data: { matches: [{ subject: row.subject, receivedAt: row.receivedAt }], incomplete: false },
  });
  expect(requests).toEqual([
    { url: "https://api.fastmail.com/jmap/session", authorization: `Bearer ${config.token}` },
    { url: config.apiUrl, authorization: `Bearer ${config.token}` },
  ]);
});

test("the configured Amsterdam endpoint must match Fastmail's session discovery", async () => {
  const apiUrl = "https://ams.api.fastmail.com/jmap/api/";
  const { configure, requests, replies } = await fixture({ ...config, apiUrl });
  const read = configure()!;
  expect(await invoke(read)).toMatchObject({ kind: "unavailable" });
  expect(requests.map(({ url }) => url)).toEqual(["https://api.fastmail.com/jmap/session"]);

  replies.splice(1, 0, () => Response.json({ ...session, apiUrl }));
  expect(await invoke(read)).toMatchObject({ kind: "untrusted" });
  expect(requests.at(-1)?.url).toBe(apiUrl);
});

test("each call re-reads the file, so a rotated token is used and a removed file revokes", async () => {
  const rotated = await fixture();
  const read = rotated.configure()!;
  await writeFile(rotated.path, JSON.stringify({ ...config, token: "fmu1-rotated" }));
  await invoke(read);
  expect(rotated.requests[0]?.authorization).toBe("Bearer fmu1-rotated");

  const removed = await fixture();
  const removedRead = removed.configure()!;
  await unlink(removed.path);
  expect(await invoke(removedRead)).toEqual(revoked);
  expect(removed.requests).toEqual([]);
});

test.each([
  ["opened to other users", async (path: string) => chmod(path, 0o644)],
  [
    "pointed at another mailbox",
    async (path: string) => writeFile(path, JSON.stringify({ ...config, mailboxId: "other" })),
  ],
  [
    "replaced by a link",
    async (path: string, directory: string) => {
      const target = join(directory, "target.json");
      await writeFile(target, JSON.stringify(config), { mode: 0o600 });
      await unlink(path);
      await symlink(target, path);
    },
  ],
  ["made unreadable", async (path: string) => writeFile(path, "{")],
])("a config later %s fails closed before any request", async (_, change) => {
  const { configure, path, directory, requests } = await fixture();
  const read = configure()!;
  await change(path, directory);
  expect(await invoke(read)).toEqual(revoked);
  expect(requests).toEqual([]);
});

test.each([
  ["a relative path", undefined, () => ({ [variable]: "fastmail.json" })],
  ["a missing file", undefined, (path: string) => ({ [variable]: `${path}.absent` })],
  ["a file other users can read", 0o640, undefined],
  ["invalid JSON", `{"token":"${config.token}"`, undefined],
  ["an unknown field", { ...config, password: "fixture" }, undefined],
  ["a non-Fastmail API URL", { ...config, apiUrl: "https://example.invalid/jmap/api/" }, undefined],
  [
    "an unlisted region",
    { ...config, apiUrl: "https://other.api.fastmail.com/jmap/api/" },
    undefined,
  ],
  ["a malformed token", { ...config, token: `${config.token} extra` }, undefined],
  ["an oversized file", JSON.stringify({ ...config, padding: "x".repeat(8192) }), undefined],
] as const)("startup refuses %s without echoing its contents", async (_, contents, environment) => {
  const isMode = typeof contents === "number";
  const { configure, path, requests } = await fixture(
    isMode ? config : (contents ?? config),
    isMode ? contents : 0o600,
  );
  rejection(() => configure(environment?.(path) as NodeJS.ProcessEnv | undefined));
  expect(requests).toEqual([]);
});

test("startup refuses a symlinked or multiply linked config", async () => {
  const linked = await fixture();
  const alias = join(linked.directory, "alias.json");
  await symlink(linked.path, alias);
  rejection(() => linked.configure({ [variable]: alias }));

  const hard = await fixture();
  await link(hard.path, join(hard.directory, "second.json"));
  rejection(() => hard.configure());
});

test.each([
  "OVERSEER_BRAIN_CREDENTIALS",
  "OVERSEER_OLLAMA_CREDENTIALS",
  "OVERSEER_ANTHROPIC_CREDENTIALS",
  "OVERSEER_T3_CREDENTIAL",
  "OVERSEER_CODING_T3_CREDENTIAL",
  "OVERSEER_PORTABLE_READ_CONFIG",
])("startup refuses a config that is also %s", async (other) => {
  const { configure, path } = await fixture();
  const message = rejection(() => configure({ [variable]: path, [other]: path }));
  expect(message).toContain(other);
});

test("a config removed while the search is in flight withholds the reply", async () => {
  const { configure, path, requests, replies } = await fixture();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  replies[1] = async () => {
    reached.resolve();
    await release.promise;
    return Response.json(search);
  };
  const pending = invoke(configure()!);
  await reached.promise;
  await unlink(path);
  release.resolve();
  expect(await pending).toEqual(revoked);
  expect(requests).toHaveLength(2);
});

test("a FIFO at the config path is refused without waiting for a writer", async () => {
  const { configure, path, directory } = await fixture();
  const read = configure()!;
  await unlink(path);
  expect(spawnSync("mkfifo", ["-m", "600", path]).status).toBe(0);
  expect(await invoke(read)).toEqual(revoked);
  rejection(() => configure());

  const fresh = join(directory, "fresh.fifo");
  expect(spawnSync("mkfifo", ["-m", "600", fresh]).status).toBe(0);
  rejection(() => configure({ [variable]: fresh }));
});

test("startup refuses a config reached through another credential's link", async () => {
  const { configure, path, directory } = await fixture();
  const alias = join(directory, "brain.json");
  await symlink(path, alias);
  const message = rejection(() =>
    configure({ [variable]: path, OVERSEER_BRAIN_CREDENTIALS: alias }),
  );
  expect(message).toContain("OVERSEER_BRAIN_CREDENTIALS");
});

test("another credential path that cannot be inspected does not stop a valid config", async () => {
  const { configure, path } = await fixture();
  expect(
    configure({ [variable]: path, OVERSEER_BRAIN_CREDENTIALS: `${path}/child` }),
  ).toBeDefined();
});
