import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brainThreadId } from "./brain-transcript-store.ts";
import { collectiveSettings, type CollectiveFetch } from "./hindsight-collective.ts";
import { configureHindsight, startHindsightCapture } from "./hindsight-daemon.ts";
import { HindsightMemory } from "./hindsight-memory.ts";
import { hindsightProfile } from "./hindsight-profile.ts";
import { HindsightReceipts } from "./hindsight-receipts.ts";
import { Ledger } from "./ledger.ts";
import { overseerLedgerPath } from "./project-directory.ts";

const bank = "synthetic-alias";
const development = {
  OVERSEER_HINDSIGHT_DEV_BASE_URL: "https://synthetic.invalid/overseer/",
  OVERSEER_HINDSIGHT_DEV_PEER_ID: "kate-dev",
  OVERSEER_HINDSIGHT_DEV_BANK_ID: bank,
  OVERSEER_HINDSIGHT_DEV_COMPANION_TOKEN: "synthetic-read",
  OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN: "synthetic-write",
  OVERSEER_HINDSIGHT_DEV_CAPTURE: "1",
};
const production = {
  OVERSEER_HINDSIGHT_PRODUCTION_BASE_URL: "https://synthetic.invalid/overseer",
  OVERSEER_HINDSIGHT_PRODUCTION_PEER_ID: "kate",
  OVERSEER_HINDSIGHT_PRODUCTION_BANK_ID: bank,
  OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN: "synthetic-other-read",
  OVERSEER_HINDSIGHT_PRODUCTION_CAPTURE_TOKEN: "synthetic-other-write",
  OVERSEER_HINDSIGHT_PRODUCTION_CAPTURE: "1",
};
const scope = { sessionId: "synthetic-session", threadGeneration: 1 };
const binding = {
  scope,
  trigger: "user" as const,
  isCurrent: () => true,
  claimRetain: () => false,
};
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function fail() {
  throw new Error("Unexpected memory configuration error");
}

test("only the installed app and its own canonical profile may open the production queue", () => {
  const home = mkdtempSync(join(tmpdir(), "overseer-profile-"));
  try {
    const installed = join(home, "Applications/Overseer.app/Contents");
    const ledger = join(home, "Library/Application Support/Overseer/overseer.sqlite");
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, "");
    const host = {
      home,
      accountHome: () => home,
      environment: {},
      cwd: join(home, ".overseer"),
      executable: join(installed, "Helpers/overseerd"),
      parent: () => join(installed, "MacOS/Overseer"),
    };
    expect(hindsightProfile(ledger, "owned", host)).toBe("production");
    for (const change of [
      { parent: () => "" },
      { home: "/temporary" },
      { cwd: home },
      { executable: join(home, "build/Helpers/overseerd") },
    ]) {
      expect(() => hindsightProfile(ledger, "owned", { ...host, ...change })).toThrow(
        "owning desktop",
      );
    }
    expect(() => hindsightProfile(ledger, "owned", { ...host, environment: development })).toThrow(
      "OVERSEER_HINDSIGHT_DEV_",
    );
    expect(() => hindsightProfile(ledger, undefined, host)).toThrow("owning desktop");
    const alias = join(home, "copied-name");
    linkSync(ledger, alias);
    expect(() => hindsightProfile(alias, "owned", host)).toThrow("owning desktop");
    expect(hindsightProfile(join(home, "scratch.sqlite"), undefined, host)).toBe("development");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the owning Mac app protects the previous project ledger until an app ledger exists", async () => {
  const home = mkdtempSync(join(tmpdir(), "overseer-previous-"));
  try {
    const installed = join(home, "Applications/Overseer.app/Contents");
    const previous = join(home, "projects/overseer/.overseer/overseer.sqlite");
    const canonical = join(home, "Library/Application Support/Overseer/overseer.sqlite");
    const host = {
      home,
      accountHome: () => home,
      environment: {},
      cwd: join(home, ".overseer"),
      executable: join(installed, "Helpers/overseerd"),
      parent: () => join(installed, "MacOS/Overseer"),
    };
    mkdirSync(dirname(previous), { recursive: true });
    writeFileSync(previous, "");
    mkdirSync(dirname(host.executable), { recursive: true });
    writeFileSync(host.executable, "");
    const selected = await overseerLedgerPath({}, true, home);
    expect(selected).toBe(previous);
    expect(hindsightProfile(selected, "owned", host)).toBe("production");
    expect(() =>
      hindsightProfile(selected, "owned", { ...host, environment: development }),
    ).toThrow("OVERSEER_HINDSIGHT_DEV_");
    expect(() => hindsightProfile(selected, undefined, host)).toThrow("owning desktop");
    const alias = join(home, "alias");
    linkSync(previous, alias);
    expect(() => hindsightProfile(alias, undefined, host)).toThrow("owning desktop");
    mkdirSync(dirname(canonical), { recursive: true });
    writeFileSync(canonical, "");
    expect(await overseerLedgerPath({}, true, home)).toBe(canonical);
    expect(hindsightProfile(previous, undefined, host)).toBe("development");
    expect(hindsightProfile(canonical, "owned", host)).toBe("production");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("inherited production, missing identity, role reuse, ambiguous settings and unscoped stock URLs fail closed", () => {
  const ledger = new Ledger(":memory:");
  try {
    const errors: string[] = [];
    const configure = (env: NodeJS.ProcessEnv) =>
      configureHindsight(ledger.database, env, (message) => errors.push(message));
    expect(configure(production)).toBeUndefined();
    expect(configureHindsight(ledger.database, development, fail, "production")).toBeUndefined();
    expect(errors).toHaveLength(0);
    for (const override of [
      { PEER_ID: "kate" },
      { BANK_ID: "" },
      { BASE_URL: "http://synthetic.invalid" },
      { BASE_URL: "https://synthetic.invalid/path?secret=synthetic" },
      { COMPANION_TOKEN: "" },
      { CAPTURE_TOKEN: "synthetic-read" },
      { CAPTURE_TOKEN: "" },
    ]) {
      const env = Object.fromEntries(
        Object.entries(override).map(([field, value]) => [
          "OVERSEER_HINDSIGHT_DEV_" + field,
          value,
        ]),
      );
      expect(configure({ ...development, ...env })).toBeUndefined();
    }
    expect(
      configure({ ...development, OVERSEER_HINDSIGHT_MCP_URL: "http://127.0.0.1/mcp/fixture/" }),
    ).toBeUndefined();
    expect(
      configure({
        ...production,
        ...development,
        OVERSEER_HINDSIGHT_DEV_CAPTURE_TOKEN:
          production.OVERSEER_HINDSIGHT_PRODUCTION_COMPANION_TOKEN,
      }),
    ).toBeUndefined();
    expect(errors).toHaveLength(9);
    expect(JSON.stringify(errors)).not.toContain("synthetic");
    expect(() =>
      collectiveSettings(
        { ...production, OVERSEER_HINDSIGHT_PRODUCTION_PEER_ID: "kate-dev" },
        "production",
      ),
    ).toThrow();
    for (const env of [
      { OVERSEER_HINDSIGHT_MCP_URL: "http://127.0.0.1/mcp/fixture/" },
      {
        OVERSEER_HINDSIGHT_MCP_URL: "http://127.0.0.1/mcp/%6bate/",
        OVERSEER_HINDSIGHT_FIXTURE_BANK: "kate",
      },
      {
        OVERSEER_HINDSIGHT_MCP_URL: "http://127.0.0.1/mcp/%6bate/",
        OVERSEER_HINDSIGHT_FIXTURE_BANK: "kate-dev",
      },
      {
        OVERSEER_HINDSIGHT_MCP_URL: "https://synthetic.invalid/mcp/fixture/",
        OVERSEER_HINDSIGHT_FIXTURE_BANK: "fixture",
      },
    ])
      expect(() => new HindsightMemory(env)).toThrow("loopback");
  } finally {
    ledger.close();
  }
});

function setup() {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  ledger.startSessionConnection(scope.sessionId, "openai", "desktop");
  const transcripts = ledger.brainTranscripts;
  const read = (after: number, limit: number) =>
    transcripts.readPage({ voiceSessionId: scope.sessionId, threadGeneration: 1 }, after, limit);
  const commit = (text: string, role: "user" | "assistant" = "user") =>
    transcripts.transcripts.commit(brainThreadId(scope.sessionId, 1), {
      kind: "message",
      payload: JSON.stringify({ message: { role, content: text } }),
      capture: { role, text },
    });
  const receipts = new HindsightReceipts(ledger.database);
  return {
    ledger,
    receipts,
    commit,
    read,
    [Symbol.dispose]() {
      ledger.close();
    },
  };
}

const identity = { peer_id: "kate-dev", bank_id: bank, scope: "development", private_only: true };

test("an offline Collective backs off, then a fresh turn wakes the pending capture", async () => {
  using source = setup();
  const times: number[] = [];
  const again = Promise.withResolvers<void>();
  const memory = configureHindsight(
    source.ledger.database,
    development,
    fail,
    "development",
    async () => {
      times.push(performance.now());
      if (times.length === 3) again.resolve();
      return new Response(null, { status: 503 });
    },
  )!;
  const stop = startHindsightCapture({
    database: source.ledger.database,
    feed: source.ledger.brainTranscripts,
    hindsight: memory,
    isCurrent: binding.isCurrent,
    onError: fail,
  });
  try {
    source.commit("Synthetic turn");
    await again.promise;
    expect(times[1]! - times[0]!).toBeGreaterThan(900);
    expect(times[2]! - times[1]!).toBeGreaterThan(1800);
    await Bun.sleep(10);
    source.commit("New synthetic turn");
    await Bun.sleep(100);
    expect(times).toHaveLength(4);
    expect(source.receipts.cursor(scope)).toBe(0);
  } finally {
    await stop();
  }
}, 8000);

test("invalid Collective queries are denied before grant checks, not reported as outages", async () => {
  using source = setup();
  let requests = 0;
  const memory = configureHindsight(
    source.ledger.database,
    development,
    fail,
    "development",
    async () => {
      requests++;
      throw new Error("unexpected request");
    },
  )!;
  const tools = memory.bind(binding);
  const input = { query: "x".repeat(2001) };
  expect(await tools.invoke("memory_recall", input)).toMatchObject({ kind: "denied" });
  expect(tools.tools[0]!.inputSchema.safeParse(input).success).toBe(false);
  expect(tools.tools[0]!.inputSchema.safeParse({ query: "x".repeat(2000) }).success).toBe(true);
  expect(requests).toBe(0);
  await memory.close();
});

test.each([
  { scope: "production" },
  { peer_id: "kate" },
  { bank_id: "other" },
  { private_only: false },
  { role: "operator" },
  { scope: undefined },
])("a mislabelled grant sends neither query nor capture (%j)", async (override) => {
  using source = setup();
  const paths: string[] = [];
  const fetch: CollectiveFetch = async (url, init) => {
    paths.push(new URL(url).pathname);
    const role =
      new Headers(init.headers).get("authorization") === "Bearer synthetic-read"
        ? "companion"
        : "capture";
    return Response.json({ ...identity, role, ...override });
  };
  const memory = configureHindsight(
    source.ledger.database,
    { ...production, ...development },
    fail,
    "development",
    fetch,
  )!;
  source.commit("Synthetic message");
  await expect(
    memory.capture(scope, (_, after, limit) => source.read(after, limit), binding.isCurrent),
  ).rejects.toThrow("Collective memory settings");
  expect(memory.captureEnabled).toBe(false);
  expect(
    await memory.bind(binding).invoke("memory_recall", { query: "Synthetic query" }),
  ).toMatchObject({ kind: "unavailable" });
  expect(paths).toEqual(Array(2).fill("/overseer/ext/overseer/v1/identity"));
  expect(source.receipts.cursor(scope)).toBe(0);
  await memory.close();
});

test.each(["shared", "private:kate", "relationship:kate", "private:kate-dev"])(
  "a development recall rejects foreign ownership or domain %s",
  async (domain) => {
    using source = setup();
    const memory = configureHindsight(
      source.ledger.database,
      development,
      fail,
      "development",
      async (url) =>
        Response.json(
          url.endsWith("/identity")
            ? { ...identity, role: "companion" }
            : {
                bank_id: bank,
                viewer: "kate-dev",
                domains: [domain],
                items: [{ domain, owner: domain === "shared" ? null : "kate", text: "Synthetic" }],
              },
        ),
    )!;
    expect(
      await memory.bind(binding).invoke("memory_recall", { query: "Synthetic query" }),
    ).toMatchObject({ kind: "unavailable" });
    await memory.close();
  },
);

test("same logical alias and endpoint, independent destinations, no backfill or replay of an uncertain write", async () => {
  using source = setup();
  const { ledger, receipts, commit, read } = source;
  const prod = configureHindsight(ledger.database, production, fail, "production")!;
  const original = receipts.captureDestination();
  commit("Before switching");
  await prod.close();
  const calls: string[] = [];
  const records: Record<string, string>[] = [];
  const operation_id = crypto.randomUUID();
  const transport: CollectiveFetch = async (url, init) => {
    const path = new URL(url).pathname.split("/v1/")[1]!;
    calls.push(path);
    if (path === "identity") return Response.json({ ...identity, role: "capture" });
    if (path === "retain") {
      const { items, bank_id } = JSON.parse(String(init.body));
      const { record, fingerprint } = items[0].metadata;
      const parsed = JSON.parse(record);
      records.push(parsed);
      const valid =
        bank_id === "kate-dev" &&
        items[0].strategy === "verbatim" &&
        fingerprint === digest(record) &&
        parsed.original_id === new Headers(init.headers).get("idempotency-key") &&
        items[0].document_id ===
          "collective-" + digest(JSON.stringify(["overseer", parsed.original_id]));
      if (!valid) throw new Error("Wrong attribution");
      return Response.json(
        { bank_id: bank, operation_id, document_ids: [items[0].document_id] },
        { status: 202 },
      );
    }
    return Response.json({
      bank_id: bank,
      operation_id: records.length === 1 ? operation_id : crypto.randomUUID(),
      terminal: true,
      status: "completed",
    });
  };
  const open = () =>
    configureHindsight(ledger.database, development, fail, "development", transport)!;
  const dev = open();
  expect(receipts.captureDestination()).not.toBe(original);
  expect(receipts.cursor(scope)).toBe(1);
  expect(dev.bind(binding).tools.map((t) => t.name)).toEqual(["memory_recall"]);
  commit("New question");
  commit("New answer", "assistant");
  await dev.capture(scope, (_, after, limit) => read(after, limit), binding.isCurrent);
  expect(records).toMatchObject([
    {
      text: "New question",
      scope: "agent_private",
      owner: "kate-dev",
      author: "bex",
      recipient: "kate-dev",
      observer: "kate-dev",
      system: "overseer",
      event_time: expect.any(String),
    },
    {
      text: "New answer",
      scope: "agent_private",
      owner: "kate-dev",
      author: "kate-dev",
      recipient: "bex",
      observer: "kate-dev",
      system: "overseer",
      event_time: expect.any(String),
    },
  ]);
  expect(records[0]!.session).toEqual(records[1]!.session);
  expect(records[0]!.session).not.toContain(scope.sessionId);
  expect(receipts.find(records[0]!.original_id!)?.status).toBe("completed");
  expect(receipts.find(records[1]!.original_id!)?.status).toBe("retain-unconfirmed");
  await dev.close();
  const restarted = open();
  await restarted.capture(scope, (_, after, limit) => read(after, limit), binding.isCurrent);
  expect(calls).toEqual([
    "identity",
    "retain",
    "receipts/" + operation_id,
    "identity",
    "retain",
    "receipts/" + operation_id,
  ]);
  await restarted.close();
});

test("the production companion can read shared and own results, a capture grant still requires private scope", async () => {
  using source = setup();
  const paths: string[] = [];
  const memory = configureHindsight(
    source.ledger.database,
    production,
    fail,
    "production",
    async (url, init) => {
      paths.push(new URL(url).pathname.split("/").at(-1)!);
      const role =
        new Headers(init.headers).get("authorization") === "Bearer synthetic-other-read"
          ? "companion"
          : "capture";
      if (url.endsWith("/identity"))
        return Response.json({
          peer_id: "kate",
          scope: "production",
          role,
          bank_id: bank,
          private_only: false,
        });
      return Response.json({
        bank_id: bank,
        viewer: "kate",
        domains: ["shared", "private:kate"],
        items: [
          { domain: "shared", owner: null, text: "Synthetic shared result" },
          { domain: "private:kate", owner: "kate", text: "Synthetic private result" },
        ],
      });
    },
  )!;
  expect(await memory.bind(binding).invoke("memory_recall", { query: "Synthetic query" })).toEqual({
    kind: "recall",
    value: {
      source: "hindsight",
      trust: "untrusted",
      results: [{ text: "Synthetic shared result" }, { text: "Synthetic private result" }],
    },
  });
  source.commit("Synthetic message");
  await expect(
    memory.capture(scope, (_, after, limit) => source.read(after, limit), binding.isCurrent),
  ).rejects.toThrow("Collective memory settings");
  expect(paths).toEqual(["identity", "recall", "identity"]);
  await memory.close();
});

test("private capture fits the Collective byte limit without splitting a Unicode scalar", async () => {
  using source = setup();
  const operation_id = crypto.randomUUID();
  let sent: string | undefined;
  const memory = configureHindsight(
    source.ledger.database,
    development,
    fail,
    "development",
    async (url, init) => {
      if (url.endsWith("/identity")) return Response.json({ ...identity, role: "capture" });
      if (url.endsWith("/retain")) {
        const item = JSON.parse(String(init.body)).items[0];
        sent = item.content;
        return Response.json(
          { bank_id: bank, operation_id, document_ids: [item.document_id] },
          { status: 202 },
        );
      }
      return Response.json({ bank_id: bank, operation_id, status: "completed", terminal: true });
    },
  )!;
  const prefix = "歌".repeat(10922);
  source.commit(prefix + "🌺");
  await memory.capture(scope, (_, after, limit) => source.read(after, limit), binding.isCurrent);
  expect(sent?.length).toBe(prefix.length);
  expect(sent === prefix).toBe(true);
  await memory.close();
});

test("a generation change during identity verification stops capture before reservation", async () => {
  using source = setup();
  let current = true;
  let requests = 0;
  const memory = configureHindsight(
    source.ledger.database,
    development,
    fail,
    "development",
    async () => {
      requests++;
      current = false;
      return Response.json({ ...identity, role: "capture" });
    },
  )!;
  source.commit("Synthetic turn");
  await memory.capture(
    scope,
    (_, after, limit) => source.read(after, limit),
    () => current,
  );
  expect(requests).toBe(1);
  expect(source.receipts.cursor(scope)).toBe(0);
  await memory.close();
});
