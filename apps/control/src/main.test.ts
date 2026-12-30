import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCodexCredentials } from "@overseer/brain-operator/testing";
import { loginFolder, readDesktopInstance } from "@overseer/protocol/desktop-instance";
import { Ledger } from "./ledger.ts";
import { arrival, freePort, until } from "@overseer/test-support";

const entrypoint = join(import.meta.dir, "main.ts");

test("offline grant inspection skips daemon startup, ledger migrations and the MCP transport", () => {
  const home = mkdtempSync(join(tmpdir(), "overseerd-offline-"));
  try {
    const database = join(home, "ledger.sqlite");
    new Ledger(database).close();
    // Inspect the fresh CLI process, since this test runner already loaded the ledger.
    const preload = join(home, "imports.js");
    writeFileSync(
      preload,
      'process.on("exit", () => console.error(JSON.stringify(Object.keys(require.cache))));',
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--preload",
        preload,
        entrypoint,
        "plugins",
        "mcp",
        "grants",
      ],
      { cwd: home, env: { HOME: home, OVERSEER_DATABASE: database } },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe("[]\n");
    const imports: string[] = JSON.parse(result.stderr.toString());
    expect(imports).toContain(join(import.meta.dir, "portable-mcp-cli.ts"));
    expect(imports).not.toContain(join(import.meta.dir, "runtime.ts"));
    expect(imports).not.toContain(join(import.meta.dir, "ledger.ts"));
    expect(imports.filter((path) => path.includes("@modelcontextprotocol/sdk/"))).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** Run the real CLI with only the test's T3 settings, never the developer's live ones. */
async function serveDaemon(environment: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), "overseerd-startup-"));
  const inherited: Record<string, string | undefined> = { ...process.env };
  delete inherited.OVERSEER_BRAIN_CREDENTIALS;
  delete inherited.OVERSEER_BRAIN_MODEL;
  delete inherited.OVERSEER_FIREWORKS_KEY_FILE;
  delete inherited.OVERSEER_T3_ORIGIN;
  delete inherited.OVERSEER_T3_PROJECT_ID;
  const port = freePort();
  const child = Bun.spawn(["bun", entrypoint], {
    // A temporary cwd keeps Bun from loading the repository's .env into the daemon.
    cwd: directory,
    env: {
      ...inherited,
      HOME: directory,
      XDG_RUNTIME_DIR: directory,
      OPENAI_API_KEY: "local-test-key",
      OVERSEER_PROJECT_DIR: directory,
      OVERSEER_PORT: String(port),
      OVERSEER_DATABASE: join(directory, "ledger.sqlite"),
      OVERSEER_T3_WORKSPACE: join(directory, "operator"),
      ...environment,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  try {
    const body = await until(async () => {
      const read = await fetch(`http://127.0.0.1:${port}/health`).then(
        (response) => (response.ok ? response.json() : undefined),
        () => undefined,
      );
      return read && read.operator?.status !== "connecting" && read;
    }, "overseerd to report its operator state");
    child.kill("SIGTERM");
    // A daemon that ignores SIGTERM fails here, and `finally` kills it.
    const exitCode = await arrival(child.exited, "overseerd to exit after SIGTERM");
    return { body, exitCode, stderr: await stderr };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a ledger that cannot be copied keeps the daemon running, and says what did not happen", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overseerd-conversation-"));
  try {
    const database = join(directory, "ledger.sqlite");
    writeFileSync(
      database,
      Bun.gunzipSync(readFileSync(join(import.meta.dir, "ledger-v15.25.1.sqlite.gz"))),
    );
    mkdirSync(`${database}.v80-before-main-conversation/occupied`, { recursive: true });
    const { body, exitCode, stderr } = await serveDaemon({ OVERSEER_DATABASE: database });
    expect(body).toMatchObject({ ok: true });
    expect(exitCode).toBe(0);
    expect(stderr).toContain("Sessions were not joined into the main conversation");
    expect(stderr).toContain("before-main-conversation");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

function credentialFile(contents: string) {
  const directory = mkdtempSync(join(tmpdir(), "overseerd-credential-"));
  const path = join(directory, "t3.json");
  writeFileSync(path, contents);
  return { path, [Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }) };
}

const unreachableCredential = JSON.stringify({
  origin: "http://127.0.0.1:1",
  clientId: "client",
  accessToken: "token",
  expiresAt: Date.now() + 60_000,
});

// Each case boots one or two real daemons, which can outlast the default 5 s on a cold runner.
describe("overseerd startup without T3 Code", () => {
  test("reports a missing Brain credential without asking for T3 sign-in", async () => {
    const { body, exitCode, stderr } = await serveDaemon({
      OVERSEER_T3_CREDENTIAL: join(tmpdir(), `missing-${crypto.randomUUID()}.json`),
    });
    expect(body).toEqual({
      ok: true,
      operator: { status: "unavailable", reason: "credential-missing" },
    });
    expect(stderr).not.toContain("T3 Code");
    expect(stderr).not.toContain("    at ");
    expect(exitCode).toBe(0);
  });

  test("serves with a malformed credential, including valid JSON of the wrong shape", async () => {
    for (const contents of ["{", "null"]) {
      using credential = credentialFile(contents);
      const { body, stderr } = await serveDaemon({ OVERSEER_T3_CREDENTIAL: credential.path });
      expect(body.operator).toEqual({ status: "unavailable", reason: "credential-missing" });
      expect(stderr).not.toContain(credential.path);
    }
  });

  test("serves while T3 is unreachable, with or without a configured project", async () => {
    for (const project of [{}, { OVERSEER_T3_PROJECT_ID: "project-1" }] as Record<
      string,
      string
    >[]) {
      using credential = credentialFile(unreachableCredential);
      const { body, exitCode, stderr } = await serveDaemon({
        OVERSEER_T3_CREDENTIAL: credential.path,
        ...project,
      });
      expect(body.operator).toEqual({ status: "unavailable", reason: "credential-missing" });
      expect(stderr).not.toContain("T3 Code");
      expect(exitCode).toBe(0);
    }
  });
});

const operatorStatus = async (port: number) =>
  (
    (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
      operator: { status: string };
    }
  ).operator.status;

/** Run the real CLI with its own home, ledger, operator workspace, and local T3 stand-in. */
function daemonFixture({ omitOpenAiKey = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "overseerd-owner-"));
  const config = join(home, ".overseer");
  mkdirSync(config);
  const port = freePort();
  const workspaceRoot = join(home, "operator");
  let requests = 0;
  let onRequest: (() => Promise<void>) | undefined;
  const t3 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      await onRequest?.();
      const { id, method } = await request.json();
      if (id === undefined) return new Response(null, { status: 202 });
      const result = method === "tools/call" ? { structuredContent: { workspaceRoot } } : {};
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  const credentials = join(home, "brain.json");
  writeFileSync(credentials, JSON.stringify(fakeCodexCredentials()), { mode: 0o600 });
  const settings = {
    OVERSEER_BRAIN_CREDENTIALS: credentials,
    OVERSEER_BACKGROUND_INSTANCE: "codexo",
    OVERSEER_OPERATOR_DRIVER: "t3",
    ...(!omitOpenAiKey && { OPENAI_API_KEY: "local-test-key" }),
    OVERSEER_T3_CREDENTIAL: join(home, "t3.json"),
    OVERSEER_T3_PROJECT_ID: "fixture",
    OVERSEER_PROJECT_DIR: home,
    OVERSEER_PORT: String(port),
    OVERSEER_CONTROL_TOKEN: "local-control-token",
  };
  writeFileSync(
    settings.OVERSEER_T3_CREDENTIAL,
    JSON.stringify({
      origin: t3.url.origin,
      clientId: "test",
      accessToken: "test",
      expiresAt: Date.now() + 60_000,
    }),
  );
  writeFileSync(
    join(config, "daemon.env"),
    Object.entries(settings)
      .map(([key, value]) => `${key}="${value}"`)
      .join("\n"),
  );
  const children: Bun.Subprocess[] = [];
  return {
    port,
    config,
    home,
    get requests() {
      return requests;
    },
    onRequest(callback: () => Promise<void>) {
      onRequest = callback;
    },
    spawn(desktopOwned: boolean, extra: Record<string, string> = {}) {
      const child = Bun.spawn(
        [process.execPath, entrypoint, ...(desktopOwned ? ["--desktop-owned"] : [])],
        {
          cwd: home,
          env: { HOME: home, PATH: process.env.PATH, ...(desktopOwned ? {} : settings), ...extra },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      children.push(child);
      return child;
    },
    async close() {
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
      await Promise.all(children.map((child) => child.exited));
      await t3.stop(true);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function quietPrepRoute(effort: string, fallback?: { provider: string; model: string }) {
  const backup = fallback
    ? `[tandems.backup]
provider = "${fallback.provider}"
model = "${fallback.model}"
effort = "high"
description = "Backup"`
    : "";
  return `version = 1
[subagents.quietPrep]
tandem = "primary"
${fallback ? 'fallbackTandem = "backup"' : ""}
[tandems.primary]
provider = "ollama-cloud"
model = "glm-5.3"
effort = "${effort}"
description = "Fixture"
${backup}
`;
}

describe("overseerd route validation", () => {
  for (const existing of [false, true]) {
    test.each([
      ["unsupported effort", "OVERSEER_SUBAGENTS_CONFIG: glm-5.3 does not take effort medium"],
      ["missing key", "OPENAI_API_KEY is required"],
      ["invalid endpoint", "brain baseUrl override must point at a loopback host"],
    ] as const)(
      `rejects %s before T3 or ${existing ? "migration" : "ledger creation"}`,
      async (problem, message) => {
        const fixture = daemonFixture({ omitOpenAiKey: problem === "missing key" });
        try {
          const path = join(fixture.config, "overseer.sqlite");
          const config = join(fixture.home, "routes.toml");
          writeFileSync(
            config,
            quietPrepRoute(problem === "unsupported effort" ? "medium" : "low"),
          );
          if (existing) {
            const ledger = new Ledger(path);
            ledger.database.exec("DROP TABLE watch_event_claims; PRAGMA user_version=50");
            ledger.close();
          }
          const before = existing ? readFileSync(path) : undefined;
          const child = fixture.spawn(existing, {
            OVERSEER_SUBAGENTS_CONFIG: config,
            ...(problem === "invalid endpoint" && {
              OVERSEER_BRAIN_BASE_URL: "https://private.invalid",
            }),
          });
          expect(await child.exited).toBe(1);
          const stderr = await new Response(child.stderr).text();
          expect(stderr).toContain(message);
          if (before) expect(readFileSync(path).equals(before)).toBe(true);
          else expect(existsSync(path)).toBe(false);
          expect(fixture.requests).toBe(0);
          expect(stderr).toStartWith("overseerd could not start: ");
          expect(stderr).not.toContain("private.invalid");
          expect(stderr).not.toContain("local-test-key");
          expect(await new Response(child.stdout).text()).toBe("");
        } finally {
          await fixture.close();
        }
      },
    );
  }

  test("checks the fallback provider before startup and serves with a valid route", async () => {
    const fixture = daemonFixture();
    try {
      const config = join(fixture.home, "routes.toml");
      const env = { OVERSEER_SUBAGENTS_CONFIG: config };
      writeFileSync(
        config,
        quietPrepRoute("low", { provider: "anthropic", model: "claude-haiku-5-5" }),
      );
      const rejected = fixture.spawn(false, env);
      expect(await rejected.exited).toBe(1);
      expect(await new Response(rejected.stderr).text()).toContain(
        "needs OVERSEER_ANTHROPIC_CREDENTIALS",
      );
      expect(existsSync(join(fixture.config, "overseer.sqlite"))).toBe(false);
      expect(fixture.requests).toBe(0);

      writeFileSync(
        config,
        quietPrepRoute("low", { provider: "openai-codex", model: "gpt-6.1-terra" }),
      );
      const accepted = fixture.spawn(false, {
        ...env,
        OVERSEER_BRAIN_BASE_URL: "http://127.0.0.1:1",
      });
      const reader = accepted.stdout.getReader();
      let output = "";
      while (!output.includes("overseerd listening")) {
        const { done, value } = await reader.read();
        if (done) throw new Error(await new Response(accepted.stderr).text());
        output += new TextDecoder().decode(value);
      }
      expect(output).toContain("quietPrep sends conversation excerpts to Ollama Cloud");
      expect(output).toContain("quietPrep sends conversation excerpts to the brain");
      await until(
        async () => (await operatorStatus(fixture.port)) !== "connecting",
        "the operator to connect",
      );
      expect(await operatorStatus(fixture.port)).toBe("available");
      accepted.kill("SIGTERM");
      expect(await accepted.exited).toBe(0);
    } finally {
      await fixture.close();
    }
  });
});

describe("the desktop of a daemon", () => {
  test.skipIf(!["darwin", "linux"].includes(process.platform)).each([
    ["that no app started", false, undefined],
    ["that a service started with an instance", true, "given-by-the-service"],
  ])("%s is offered to an app on the same computer", async (_, desktopOwned, given) => {
    const fixture = daemonFixture();
    try {
      const login = { XDG_RUNTIME_DIR: fixture.home };
      const folder = loginFolder(process.platform, login);
      fixture.spawn(desktopOwned, {
        ...login,
        ...(given && { OVERSEER_DESKTOP_INSTANCE: given }),
      });
      const instance = await until(
        () => readDesktopInstance("local-control-token", folder),
        "the daemon to offer its desktop",
      );
      if (given) expect(instance).toBe(given);
      expect(readDesktopInstance("another-token", folder)).toBeUndefined();
      // The owner's app shares their face from any computer, however the daemon was started.
      const face = async (method: string, body?: object) =>
        (
          await fetch(`http://127.0.0.1:${fixture.port}/v1/camera/owner-profile`, {
            method,
            headers: { Authorization: "Bearer local-control-token" },
            ...(body && { body: JSON.stringify(body) }),
          })
        ).json();
      const profile = {
        version: 1,
        model: "face_recognition_sface_2021dec.onnx",
        dims: 128,
        vector: [1, ...Array(127).fill(0)],
        enrolledAt: "2026-12-01T00:00:00Z",
      };
      const copies = new Bun.Glob("**/shared-owner-face.json*");
      const kept = () => [...copies.scanSync({ cwd: fixture.home, dot: true })];
      expect(await face("GET")).toEqual({ shared: false });
      expect(await face("PUT", profile)).toEqual({ ok: true });
      expect(await face("GET")).toEqual({ shared: true });
      expect(kept()).toHaveLength(1);
      const copy = join(fixture.home, kept()[0]!);
      expect(statSync(copy).mode & 0o777).toBe(0o600);
      expect(await face("DELETE")).toEqual({ ok: true });
      expect(await face("GET")).toEqual({ shared: false });
      expect(kept()).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
});

describe("overseerd listener ownership", () => {
  for (const desktopOwned of [false, true]) {
    test(`${desktopOwned ? "desktop" : "standalone"} owner survives a competing launch`, async () => {
      const fixture = daemonFixture();
      try {
        const sharedToken = join(fixture.config, "control-token");
        writeFileSync(sharedToken, "default-token\n");
        const owner = fixture.spawn(desktopOwned);
        if (!desktopOwned) owner.stdin.end();
        const first = await owner.stdout.getReader().read();
        expect(new TextDecoder().decode(first.value)).toContain(
          `overseerd listening on 127.0.0.1:${fixture.port}`,
        );
        await until(
          async () => (await operatorStatus(fixture.port)) !== "connecting",
          "the operator to connect",
        );
        expect(await operatorStatus(fixture.port)).toBe("available");
        expect(fixture.requests).toBe(0);
        const otherProject = join(fixture.home, "competing-project");
        const contender = fixture.spawn(!desktopOwned, {
          OVERSEER_PROJECT_DIR: otherProject,
          OVERSEER_BRAIN_BASE_URL: "https://private.invalid",
          OPENAI_API_KEY: "",
        });
        expect(await contender.exited).toBe(1);
        expect(await new Response(contender.stderr).text()).toContain(
          `Port ${fixture.port} is already in use`,
        );
        expect(fixture.requests).toBe(0);
        expect(existsSync(otherProject)).toBe(false);

        expect(readFileSync(sharedToken, "utf8")).toBe("default-token\n");
        const token = readFileSync(
          join(fixture.config, `control-token-${fixture.port}`),
          "utf8",
        ).trim();
        expect(token).toBe("local-control-token");
        const BunWebSocket = WebSocket as unknown as new (
          url: string,
          options: Bun.WebSocketOptions,
        ) => WebSocket;
        const socket = new BunWebSocket(`ws://127.0.0.1:${fixture.port}/v1/control`, {
          headers: { authorization: `Bearer ${token}` },
        });
        await new Promise<void>((resolve, reject) => {
          socket.addEventListener("open", () => resolve(), { once: true });
          socket.addEventListener(
            "error",
            () => reject(new Error("Could not connect to the owning daemon")),
            { once: true },
          );
        });
        socket.close();
        if (desktopOwned) owner.stdin.end();
        else owner.kill("SIGTERM");
        expect(await owner.exited).toBe(0);
        const next = Bun.serve({
          hostname: "127.0.0.1",
          port: fixture.port,
          fetch: () => new Response(),
        });
        next.stop(true);
      } finally {
        await fixture.close();
      }
    });
  }

  test("leaves T3 untouched, and desktop parent EOF still releases the bound port", async () => {
    const fixture = daemonFixture();
    const release = Promise.withResolvers<void>();
    try {
      fixture.onRequest(() => {
        return release.promise;
      });
      const child = fixture.spawn(true);
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(
        "overseerd listening",
      );
      await until(
        async () => (await operatorStatus(fixture.port)) !== "connecting",
        "the operator to connect",
      );
      expect(await (await fetch(`http://127.0.0.1:${fixture.port}/health`)).json()).toEqual({
        ok: true,
        operator: { status: "available" },
      });
      expect(fixture.requests).toBe(0);
      child.stdin.end();
      expect(await child.exited).toBe(0);
      const next = Bun.serve({
        hostname: "127.0.0.1",
        port: fixture.port,
        fetch: () => new Response(),
      });
      next.stop(true);
    } finally {
      release.resolve();
      await fixture.close();
    }
  });
});

describe("Mac app database path", () => {
  for (const existing of [false, true]) {
    test.skipIf(process.platform !== "darwin")(
      existing
        ? "keeps using a checkout database on upgrade"
        : "creates new databases in Application Support",
      async () => {
        const fixture = daemonFixture();
        const project = join(fixture.home, "projects", "overseer");
        const legacy = join(project, ".overseer", "overseer.sqlite");
        const applicationSupport = join(
          fixture.home,
          "Library",
          "Application Support",
          "Overseer",
          "overseer.sqlite",
        );
        try {
          if (existing) {
            mkdirSync(join(project, ".overseer"), { recursive: true });
            writeFileSync(legacy, "");
          }
          const child = fixture.spawn(true, { OVERSEER_PROJECT_DIR: "" });
          const first = await child.stdout.getReader().read();
          expect(new TextDecoder().decode(first.value)).toContain(
            `overseerd listening on 127.0.0.1:${fixture.port}`,
          );
          child.stdin.end();
          expect(await child.exited).toBe(0);
          expect(readFileSync(existing ? legacy : applicationSupport, "utf8").slice(0, 15)).toBe(
            "SQLite format 3",
          );
          expect(existsSync(existing ? applicationSupport : project)).toBe(false);
        } finally {
          await fixture.close();
        }
      },
    );
  }
});
